/*
* Transparent panels - Cinnamon desktop extension
* Transparentize your panels when there are no any maximized windows
* Copyright (C) 2016  Germán Franco Dorca
*
* This program is free software: you can redistribute it and/or modify
* it under the terms of the GNU General Public License as published by
* the Free Software Foundation, either version 3 of the License, or
* (at your option) any later version.
*
* This program is distributed in the hope that it will be useful,
* but WITHOUT ANY WARRANTY; without even the implied warranty of
* MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
* GNU General Public License for more details.
*
* You should have received a copy of the GNU General Public License
* along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

const Main = imports.ui.main;

function PanelFilter() {
	this._init();
}

PanelFilter.prototype = {
	_init: function () {
		this.filter = [true, true, true, true];
	},

	// Always ask for the current panels: Cinnamon destroys those of a monitor that
	// goes away and creates new ones when it is back.
	for_each_panel: function (callback, monitor) {
		Main.getPanels().forEach(panel => {
			if(panel && this.filter[panel.panelPosition] &&
				(panel.monitorIndex === monitor || monitor < 0))
				callback(panel, monitor);
		});
	},

	add: function (loc) {
		this.filter[loc] = true;
	},

	remove: function (loc) {
		this.filter[loc] = false;
	}
};
